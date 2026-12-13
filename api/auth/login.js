import {randomBytes,createHash} from 'node:crypto';
import {callbackFor,dashboardOrigin,flowCookies,googleEnabled,sign} from '../../lib/auth.mjs';
import {page} from '../../lib/consent-page.mjs';
import {readIntent} from '../../lib/mcp-oauth.mjs';
export default async function login(req,res){
 res.setHeader('Cache-Control','no-store');
 const issuer=dashboardOrigin(req);
 if(!issuer)return page(res,{status:400,title:'Dashboard domain required',heading:'Dashboard domain required',
  bodyHtml:'<p>Open the factory dashboard on its configured domain.</p>'});
 const callback=callbackFor(issuer);
 if(!googleEnabled())return page(res,{status:503,title:'Sign-in unavailable',heading:'Sign-in unavailable',
  bodyHtml:'<p>Google sign-in is awaiting configuration.</p>'});
 const state=randomBytes(24).toString('base64url'),nonce=randomBytes(24).toString('base64url'),verifier=randomBytes(48).toString('base64url');
 const challenge=createHash('sha256').update(verifier).digest('base64url');
 const mcp=await readIntent(req.query?.mcp,issuer)?req.query.mcp:undefined;
 const task=typeof req.query?.task==='string' && /^[A-Za-z0-9-]{1,64}$/.test(req.query.task) ? req.query.task : undefined;
 res.setHeader('Set-Cookie',flowCookies(await sign({state,nonce,verifier,mcp,task},'flow','10m',issuer),600));
 const query=new URLSearchParams({client_id:process.env.AUTH_GOOGLE_ID,redirect_uri:callback,response_type:'code',scope:'openid email',state,nonce,code_challenge:challenge,code_challenge_method:'S256',prompt:'select_account'});
 return res.redirect(302,'https://accounts.google.com/o/oauth2/v2/auth?'+query);
}
