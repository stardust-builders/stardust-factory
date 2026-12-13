import {dashboardOrigin,verify} from '../../lib/auth.mjs';
import {authorizeIntent,chatgptClient,createIntent,isCimdClient,oauthEnabled,ownerEmail,readIntent} from '../../lib/mcp-oauth.mjs';
import {escapeHtml,page} from '../../lib/consent-page.mjs';

const consentSessionAge=15*60;

export default async function handler(req,res){
  res.setHeader('Cache-Control','no-store');
  // same-origin keeps the form's Origin header; no-referrer makes browsers send "Origin: null" on the POST.
  res.setHeader('Referrer-Policy','same-origin');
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
    if(!intent)return page(res,{status:400,title:'Authorization request invalid',heading:'Authorization request invalid',
      bodyHtml:'<p>Invalid or expired authorization request.</p>'});
    const session=await verify(req,'session',issuer);
    const age=Math.floor(Date.now()/1000)-session?.iat;
    if(session?.email!==ownerEmail()||!Number.isInteger(session?.iat)||age<0||age>=consentSessionAge){
      if(req.method==='POST')return page(res,{status:401,title:'Sign-in required',heading:'Sign-in required',
      bodyHtml:'<p>Sign in to Factory and try connecting again.</p>'});
      return res.redirect(302,'/api/auth/login?mcp='+encodeURIComponent(request));
    }
    if(req.method==='POST'){
      // Navigate from a new document so form-action stays same-origin.
      const allowed=form.choice==='allow';
      const callback=new URL(await authorizeIntent(intent,issuer,allowed));
      const heading=allowed?'Connected':'Request denied';
      res.setHeader('Referrer-Policy','no-referrer');
      return page(res,{title:heading,heading,refreshUrl:callback.href,
        bodyHtml:`<p>Returning to <b>${escapeHtml(callback.host)}</b>…</p>
        <a class="button primary" href="${escapeHtml(callback.href)}">Continue</a>`});
    }
    const host=new URL(intent.redirect_uri).host;
    const cimd=isCimdClient(intent.client_id);
    const clientHost=cimd?new URL(intent.client_id).host:host;
    const client=intent.client_id===chatgptClient?`ChatGPT (${clientHost})`:clientHost;
    const clientName=!cimd&&intent.client_name
      ?`<p class="muted">The app calls itself &quot;${escapeHtml(intent.client_name)}&quot; (not verified).</p>`:'';
    return page(res,{title:`Connect ${client} to Software Factory`,heading:client,label:'Connect an app',
      bodyHtml:`<p>Create tickets and read ticket details and statuses.</p>
      <p>You will be sent back to <b>${escapeHtml(host)}</b>.</p>
      ${clientName}
      <p class="warning">Only allow this if you just started connecting an app to Factory yourself.</p>
      <form method="post" action="/api/mcp-oauth/authorize">
        <input type="hidden" name="intent" value="${escapeHtml(request)}">
        <button class="button primary" name="choice" value="allow">Allow</button>
        <button class="button secondary" name="choice" value="deny">Deny</button>
      </form>
      <p class="owner muted">Signed in as the Factory owner</p>`});
  } catch(error) {
    console.error('Factory MCP OAuth authorize failed',error.name);
    return page(res,{status:503,title:'Authorization unavailable',heading:'Authorization unavailable',
      bodyHtml:'<p>Factory authorization is temporarily unavailable.</p>'});
  }
}
